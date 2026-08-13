/**
 * A minimal in-memory stand-in for a `pg` client.
 *
 * Enough to assert *which* statements a component issues and in what order,
 * without a database. The integration suite covers whether Postgres accepts
 * them; this covers the control flow, which is where the bugs live.
 */
export class FakeDb {
  /** @param {Array<{match: RegExp, rows?: object[], rowCount?: number, throws?: Error}>} [responses] */
  constructor(responses = []) {
    this.responses = responses;
    /** @type {Array<{text: string, params: unknown[]}>} */
    this.log = [];
  }

  async query(text, params = []) {
    this.log.push({ text, params });

    for (const r of this.responses) {
      if (r.match.test(text)) {
        if (r.throws) throw r.throws;
        return { rows: r.rows ?? [], rowCount: r.rowCount ?? (r.rows?.length ?? 0) };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  /** Statements issued, normalised to one line for readable assertions. */
  get statements() {
    return this.log.map((q) => q.text.replace(/\s+/g, ' ').trim());
  }

  /** @param {RegExp} re */
  find(re) {
    return this.statements.filter((s) => re.test(s));
  }

  /** @param {RegExp} re */
  ran(re) {
    return this.statements.some((s) => re.test(s));
  }
}
