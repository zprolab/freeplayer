// jsdom cleanup between tests. Kept deliberately small: the clean-room suite
// should not depend on globals magic — every test imports what it uses.
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
