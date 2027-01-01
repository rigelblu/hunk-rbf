/** Ends a reload whose new review was ready but had to leave the one on screen in place. */
export class ReviewReloadHeldError extends Error {
  constructor() {
    super("The review can't be replaced while it is in use.");
    this.name = "ReviewReloadHeldError";
  }
}
