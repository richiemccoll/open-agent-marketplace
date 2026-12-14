import { withInterrupt } from "./interrupt.js";
import { main } from "./main.js";

process.exitCode = await withInterrupt((signal) => main(process.argv.slice(2), process, process.env, signal));
