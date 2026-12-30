import { Socket } from 'node:net';
import { inject } from 'vitest';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';
import { describeDb } from '../support/harness.js';

describeDb('Connections of the pool', () => {
  it('ask the database after 30 seconds of silence, so that a dead connection ends', async () => {
    const asked = vi.spyOn(Socket.prototype, 'setKeepAlive');
    const client = createPrismaClient(inject('appUrl'));
    try {
      await client.$queryRaw`SELECT 1`;
      expect(asked).toHaveBeenCalledWith(true, 30_000);
    } finally {
      asked.mockRestore();
      await client.$disconnect();
    }
  });
});
