// The test host is held to the same wire contract as the native host: every
// FakeBridge reply for a manifest-covered method is run through the generated
// validators. A fake that invents a shape the manifest does not describe now
// fails the test instead of making the app's wrong types look green.
import { methodResultValidators } from '@web/contract/generated/validators';

export function validateBridgeReply(method: string, reply: unknown): void {
  const validator = methodResultValidators[method];
  if (validator) validator(reply, method);
}
