/**
 * The texts of the error page.
 *
 * An error boundary runs in the browser and gets no props from the server.
 * Reading these four strings through `next-intl` would put that library on
 * every page. `route-error-copy.test.ts` keeps them equal to the catalogue.
 */
export const ROUTE_ERROR_COPY = {
  heading: 'Data se nepodařilo načíst',
  body: 'Zkuste to prosím za chvíli znovu.',
  retryCta: 'Zkusit znovu',
  homeCta: 'Na úvod',
} as const
