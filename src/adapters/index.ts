/**
 * Registry bootstrap: importing this module makes every built-in adapter
 * available to the runner. Keep real platforms out of the default graph until
 * they are implemented (Phase 2+).
 */
import { registerAdapter } from "./base.ts";
import { mockAdapter } from "./mock.ts";
import { instagramAdapter } from "./instagram.ts";
import { wechatAdapter } from "./wechat.ts";
import { youtubeBrowserAdapter } from "./youtube-browser.ts";
import { youtubeAdapter } from "./youtube.ts";
import { xhsAdapter } from "./xhs.ts";

registerAdapter(mockAdapter);
registerAdapter(xhsAdapter);
registerAdapter(wechatAdapter);
registerAdapter(youtubeAdapter);
registerAdapter(youtubeBrowserAdapter);
registerAdapter(instagramAdapter);

export * from "./base.ts";
