/**
 * Runs only the newest of a series of renders. Large diagrams defer their render by a couple of
 * frames so the progress chip can paint first; when another render starts meanwhile (the user keeps
 * scrubbing the history timeline, a new model arrives), the deferred one must not run any more: it
 * would draw a stale graph over the newer one and save its layout as the live one.
 *
 * Pure: the deferral is injected, so it is unit tested without a DOM.
 */
export class RenderGate {
  private generation = 0;

  constructor(private readonly defer: (run: () => void) => void) {}

  /** Runs `render` now, or through `defer` when `deferred`; a deferred render is dropped if `run` is called again first. */
  run(render: () => void, deferred: boolean): void {
    const generation = ++this.generation;
    const guarded = (): void => {
      if (generation === this.generation) render();
    };
    if (deferred) this.defer(guarded);
    else guarded();
  }
}
