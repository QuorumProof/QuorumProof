import { describe, expect, it } from 'vitest';
import { PrivilegeEscalationManager } from '../src/services/privilegeEscalationPrevention.js';
import { InMemoryPrivilegeEscalationStore } from '../src/stores/privilegeEscalationStore.js';

describe('PrivilegeEscalationManager MFA challenges', () => {
  it('returns a challenge without exposing its verification code', async () => {
    const manager = new PrivilegeEscalationManager({ store: new InMemoryPrivilegeEscalationStore() });

    const challenge = await manager.requireMFAForEscalation('user-1');

    expect(challenge).toMatchObject({
      userId: 'user-1',
      method: 'totp',
      attempts: 0,
    });
    expect(challenge).not.toHaveProperty('code');
  });
});
