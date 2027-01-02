import type { Wrapper } from '@opennextjs/aws/types/overrides';

export function wrapRequestBudget<T extends Wrapper>(delegate: T): T;
declare const wrapper: Wrapper;
export default wrapper;
