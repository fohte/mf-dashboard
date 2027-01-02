// A static export has no request, so awaiting search params there fails the build.
export function isStaticExport() {
  return process.env.NEXT_PUBLIC_STATIC_DEMO_BUILD === "true";
}
