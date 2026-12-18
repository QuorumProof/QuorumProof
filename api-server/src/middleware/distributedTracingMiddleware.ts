import { Request, Response, NextFunction } from 'express';
import { distributedTracer } from '../services/distributedTracing.js';

declare global {
  namespace Express {
    interface Request {
      traceId?: string;
      spanId?: string;
    }
  }
}

/**
 * W3C trace context: version-traceid-parentid-flags, all lowercase hex.
 * Versions other than 00 and all-zero IDs are invalid per the spec.
 */
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);
const HEX32_RE = /^[0-9a-f]{32}$/;

export interface InboundTraceContext {
  traceId: string;
  parentSpanId?: string;
}

/**
 * Reads the caller's trace context. A valid `traceparent` supplies both the
 * trace ID and the parent span, so a span created here links to the caller's
 * span even when it runs on another replica. Otherwise falls back to the
 * legacy `x-trace-id` / `x-parent-span-id` headers.
 */
export function readInboundTraceContext(req: Request): InboundTraceContext | null {
  const traceparent = req.get('traceparent');
  if (traceparent) {
    const match = TRACEPARENT_RE.exec(traceparent.trim());
    if (match && match[1] !== ZERO_TRACE_ID && match[2] !== ZERO_SPAN_ID) {
      return { traceId: match[1], parentSpanId: match[2] };
    }
  }

  const legacyTraceId = req.get('x-trace-id');
  if (legacyTraceId) {
    return { traceId: legacyTraceId, parentSpanId: req.get('x-parent-span-id') || undefined };
  }

  return null;
}

export function distributedTracingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = readInboundTraceContext(req);
  const traceId = inbound?.traceId ?? distributedTracer.generateTraceId();
  const parentSpanId = inbound?.parentSpanId ?? req.get('x-parent-span-id') ?? undefined;

  // Create a span for this request. Span attributes are exported to tracing
  // backends and exposed by /api/tracing, so they carry only what is needed to
  // follow the request. Client IPs and request bodies are never recorded.
  const span = distributedTracer.startSpan(`${req.method} ${req.path}`, {
    traceId,
    method: req.method,
    path: req.path,
  }, parentSpanId);

  req.traceId = traceId;
  req.spanId = span.spanId;

  // Add trace headers to response
  res.set('X-Trace-ID', traceId);
  res.set('X-Span-ID', span.spanId);
  // Downstream calls can continue this trace by forwarding this header.
  if (HEX32_RE.test(traceId)) {
    res.set('traceparent', `00-${traceId}-${span.spanId}-01`);
  }

  let finished = false;

  res.on('finish', () => {
    if (!finished) {
      finished = true;
      distributedTracer.endSpan(traceId, span.spanId, 'completed');
    }
  });

  res.on('error', (error: Error) => {
    finished = true;
    distributedTracer.endSpan(traceId, span.spanId, 'error', error.message);
  });

  next();
}
