import { resolve } from '$app/paths';

/** Path the app is served from: '' locally, '/plandom' on GitHub Pages. SvelteKit 3 no longer exports `base`. */
export const base = resolve('').slice(0, -1);
