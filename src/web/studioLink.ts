// What one mounted Studio bar has asked of the server, and how it takes that back (spec 7.4). Kept apart from the bar so
// the tests can drive it without a DOM.
export class StudioLink {
  /** Names this bar to the server, so that a page unloading stops only what its own bar started. */
  readonly owner = Math.random().toString(36).slice(2);
  /** The bar is on its way out: whatever still answers is ignored. */
  closed = false;
  private asked = false;

  constructor(private send: (owner?: string) => Promise<unknown>) {}

  /** A play is about to be sent. false: the bar is closed, send nothing. */
  playing(): boolean {
    if (this.closed) return false;
    return (this.asked = true);
  }

  /** `t`, Esc, x: stop whatever Studio is playing. Not awaited: the bar closes at once. */
  close() {
    this.end(undefined);
  }

  /** The page unloads, or the bar is unmounted under the user: stop only this bar's own track. */
  leave() {
    this.end(this.owner);
  }

  private end(owner: string | undefined) {
    if (this.closed) return;
    this.closed = true;
    if (this.asked) void this.send(owner).catch(() => {});
  }
}
