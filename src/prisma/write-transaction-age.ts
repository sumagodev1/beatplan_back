import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { detached } from '../common/context/detached.js';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { PrismaService } from './prisma.service.js';

const CHECK_MS = 15_000;
/** While it lasts, the same transaction is logged again after this time. */
const REPEAT_MS = 5 * 60_000;

type Row = {
  xids: string[];
  pid: number | null;
  database: string | null;
  application: string | null;
  state: string | null;
  seconds: number | null;
};

/**
 * Age of the oldest open write transaction of the whole PostgreSQL server, other databases included: a phone's pull
 * shows nothing newer than it, for every organization. The API role may not read the start of other roles'
 * transactions, so the age is the time since this process first saw the transaction in a snapshot: a little too short,
 * never too long. (A snapshot names it once a later transaction has ended; before that it holds nothing back.) For
 * sessions the role may read, the exact start counts.
 */
@Injectable()
export class WriteTransactionAge implements OnApplicationBootstrap, OnModuleDestroy {
  private seen = new Map<string, number>();
  private logged: { xid: string; level: 'warn' | 'alert'; at: number } | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Seconds at the last check; null = not measured (off, or the database did not answer). */
  seconds: number | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.DB_WRITE_TX_WARN_SECONDS) return;
    this.timer = setInterval(() => void detached(() => this.check()), CHECK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  status() {
    return {
      oldestWriteTransactionSeconds: this.seconds,
      warnSeconds: this.config.DB_WRITE_TX_WARN_SECONDS,
      alertSeconds: this.config.DB_WRITE_TX_ALERT_SECONDS,
    };
  }

  async check(now = Date.now()): Promise<number | null> {
    try {
      const [r] = await this.prisma.client.$queryRaw<Row[]>`
        WITH s AS MATERIALIZED (SELECT pg_current_snapshot() AS s)
        SELECT ARRAY(SELECT x::text FROM pg_snapshot_xip(s.s) x ORDER BY x) AS xids,
               a.pid, a.datname AS database, a.application_name AS application, a.state,
               extract(epoch FROM clock_timestamp() - a.xact_start)::float8 AS seconds
          FROM s LEFT JOIN pg_stat_activity a
            ON a.backend_xid::text = (pg_snapshot_xmin(s.s)::text::numeric % 4294967296)::text`;
      this.judge(r!, now);
    } catch (err) {
      this.seconds = null;
      logger.warn({ err }, 'age of the oldest write transaction not measured');
    }
    return this.seconds;
  }

  private judge(r: Row, now: number): void {
    this.seen = new Map(r.xids.map((x) => [x, this.seen.get(x) ?? now]));
    const xid = r.xids[0];
    if (!xid) {
      this.seconds = 0;
      this.logged = null;
      return;
    }
    const seconds = Math.round(Math.max((now - this.seen.get(xid)!) / 1000, r.seconds ?? 0));
    this.seconds = seconds;
    if (seconds < this.config.DB_WRITE_TX_WARN_SECONDS) return;
    const level = seconds >= this.config.DB_WRITE_TX_ALERT_SECONDS ? 'alert' : 'warn';
    const last = this.logged?.xid === xid ? this.logged : null;
    if (last && last.level === level && now - last.at < REPEAT_MS) return;
    this.logged = { xid, level, at: now };
    const { pid, database, application, state } = r;
    logger.warn(
      { ...(level === 'alert' ? { alert: true } : {}), seconds, xid, pid, database, application, state },
      'a write transaction is open for long: phones get no newer rows until it ends',
    );
  }
}
