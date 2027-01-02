import { isStaticExport } from "../../../lib/static-export";
import { CFContent } from "../../cf/page";

export { metadata } from "../../cf/page";

export default async function GroupCFPage({ params, searchParams }: PageProps<"/[groupId]/cf">) {
  const { groupId } = await params;
  const query = isStaticExport() ? {} : await searchParams;

  return <CFContent {...query} groupId={groupId} />;
}
