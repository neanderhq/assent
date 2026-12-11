export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { startReadiness } = await import("./server/readiness");
  startReadiness();
  const { startAccountMailSchedule } = await import("./server/account-mail-schedule");
  await startAccountMailSchedule();
}
