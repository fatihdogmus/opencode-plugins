import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, setup } from "./plugin.ts"

export default Plugin.define({
    id: PLUGIN_ID,
    setup: (context) => setup(context),
})
