import { data } from "react-router";

// An address under /app that no page owns. Answering it from a route, rather
// than leaving it to the router's own "no match" page, renders the same page
// on the server and in the browser (the router's version failed to hydrate),
// and the parent route has already checked the sign-in by now.
export const loader = () => {
  throw data(null, { status: 404 });
};

export default function NotFound() {
  return null;
}
