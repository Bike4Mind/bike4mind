import { toast } from 'sonner';

/** Clipboard write with toast feedback. A missing clipboard (insecure context) shows the error toast too. */
export async function copyTextWithToast(
  text: string,
  successMessage = 'Copied to clipboard!',
  errorMessage = "Couldn't copy - select the code manually"
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(successMessage);
  } catch {
    toast.error(errorMessage);
  }
}
