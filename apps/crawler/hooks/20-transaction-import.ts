import type { Hook } from "../src/hooks/types.js";
import { runImportedPaymentImport } from "../src/transaction-import/importer.js";

const hook: Hook = async (page) => runImportedPaymentImport(page);

export default hook;
