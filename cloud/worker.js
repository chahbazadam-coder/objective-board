import { DurableObject } from "cloudflare:workers";
export class Board extends DurableObject { async fetch() { return new Response("Almost ready"); } }
export default { fetch: (req, env) => env.BOARD.get(env.BOARD.idFromName("board")).fetch(req) };
