// `window.claude.use(name)`: the one way a page reaches a capability (runtime/types/claude.d.ts).
// A name resolves to its namespace when the shell serves it on this view and the runtime has its
// module, else to null. A served namespace is frozen and its promise memoized.
import { call, init, onPush, onRevoked, type Bridge } from "./bridge";
import { artifact } from "./caps/artifact";
import { assets } from "./caps/assets";
import { camera } from "./caps/camera";
import { db } from "./caps/db";
import { dictation } from "./caps/dictation";
import { downloads } from "./caps/downloads";
import { files } from "./caps/files";
import { location } from "./caps/location";
import { mcp } from "./caps/mcp";
import { motion } from "./caps/motion";
import { permissions } from "./caps/permissions";
import { room } from "./caps/room";
import { sample } from "./caps/sample";
import { screen } from "./caps/screen";
import { tts } from "./caps/tts";
import { user } from "./caps/user";

type Factory = (bridge: Bridge) => object;

// Each capability's namespace, built from the bridge. A capability added later gets one line here.
// `self` is the old name of `artifact`: both names give the one namespace.
const CAPS: Record<string, Factory> = {
  permissions, user, db, dictation, artifact, self: artifact, assets, downloads, files, mcp, room, sample, tts, camera, location, screen, motion,
};

const bridge: Bridge = Object.freeze({ call, onPush, onRevoked, init });
const served = new Map<string, Promise<object | null>>();
const built = new Map<Factory, object>();

function namespace(make: Factory): object {
  let ns = built.get(make);
  if (!ns) built.set(make, (ns = Object.freeze(make(bridge))));
  return ns;
}

function use(name: string): Promise<object | null> {
  const known = served.get(name);
  if (known) return known;
  const loading = init().then((ready) => {
    if (ready !== null && typeof name === "string" && ready.serve.includes(name) && Object.hasOwn(CAPS, name)) {
      return namespace(CAPS[name]!);
    }
    served.delete(name); // a name not served keeps no promise
    return null;
  });
  served.set(name, loading);
  return loading;
}

window.claude = Object.freeze({ use }) as unknown as FolioClaude;
// The handshake starts as the page loads, so the shell knows this document before it first calls.
void init();
