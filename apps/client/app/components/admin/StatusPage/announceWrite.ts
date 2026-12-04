import { toast } from 'sonner';
import type { StatusWriteResponse } from '@client/app/hooks/data/adminStatusPage';

/** A write that changes public output can store fine and still fail to publish; say which happened. */
export function announceWrite(response: StatusWriteResponse, done: string): void {
  if (response.published === false) {
    toast.warning('Saved, not yet public', {
      description: 'The change is stored and goes out with the next publish. Use Publish now in Preview to retry.',
    });
    return;
  }
  toast.success(done);
}
