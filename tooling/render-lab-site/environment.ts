// The standalone viewer has no SvelteKit server or local-asset middleware.
export const dev = false;
export const base = '';
export const resolve = (path: string) => `/${path.replace(/^\//, '')}`;
