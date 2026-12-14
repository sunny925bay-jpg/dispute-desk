import { describe, expect, it } from 'vitest';
import { App } from '../src/App';

// Placeholder so CI exercises the web workspace. Real component and e2e tests come in phase 5.
describe('web scaffold', () => {
  it('exports the App component', () => {
    expect(typeof App).toBe('function');
  });
});
