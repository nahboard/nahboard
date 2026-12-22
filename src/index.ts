import cliScript from "../cli/nahboard.mjs?raw";
import skillMd from "../skills/nahboard/SKILL.md?raw";
import { createApp } from "./app.ts";

const app = createApp({ cliScript, skillMd });

export default app;
