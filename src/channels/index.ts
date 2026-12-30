import type { Channel } from "./channel";
import { email } from "./email";
import { webpush } from "./webpush";

/** Every kind of channel there is, by the name stored in `channels.kind`. */
export type Registry = Record<string, Channel<any>>;

export const CHANNELS: Registry = { email, webpush };
