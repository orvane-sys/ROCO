/** A bridge address as the page may show it: a token in it stays off the screen, and so off every screenshot. */
export const shownAddress = (url: string): string => url.replace(/([?&]token=)[^&#]*/gi, '$1…')
