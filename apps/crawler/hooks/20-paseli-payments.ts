import type { Hook } from "../src/hooks/types.js";
import { runPaseliPaymentImport } from "../src/paseli/importer.js";

const hook: Hook = async (page) => runPaseliPaymentImport(page);

export default hook;
