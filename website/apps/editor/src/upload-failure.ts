/** The image picker's message for a failed upload; apart from `assets.ts` so it stays out of the editor's first chunk. */

/**
 * Why an image upload failed: the server's own words, or, when it could not be reached, what else there is to do
 * (signing in only when `signedIn` is not set).
 */
export function uploadFailure(result: { message: string; unreachable?: true }, url: string, signedIn: boolean): string {
  if (!result.unreachable) return result.message;
  return `The image server at ${url} could not be reached. Start pb-assets${signedIn ? '' : ', sign in to use your account’s,'} or pick an image already in this site.`;
}
