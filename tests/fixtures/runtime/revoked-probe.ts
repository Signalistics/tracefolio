// The page runtime as served, plus one test-only hook: the bridge's `onRevoked` on window, which no
// capability hands a page until db lands. The live-reload e2e test serves this bundle in place of
// /_runtime/0.2.99.js, so the page listens through the real bridge module.
import "../../../runtime/src/index";
import { onRevoked } from "../../../runtime/src/bridge";

(window as unknown as { __folioOnRevoked: typeof onRevoked }).__folioOnRevoked = onRevoked;
