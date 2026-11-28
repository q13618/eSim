import { config } from '../config.js';
import { live } from './live.js';
import { mock } from './mock.js';

export const telnyx = config.telnyxKey ? live : mock;
export { mock };
