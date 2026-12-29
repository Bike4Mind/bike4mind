export async function withinTriageBudget<T>(
  deadline: number,
  work: () => Promise<T>,
  message = 'DLQ triage deadline reached'
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(message);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
