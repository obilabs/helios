import { describe, it, expect } from 'vitest';
import { passwordFormProblem } from './changeOwnPassword';

describe('passwordFormProblem', () => {
  it('accepts matching passwords of at least 8 characters', () => {
    expect(passwordFormProblem('long-enough', 'long-enough')).toBeNull();
  });
  it('says when the two new passwords differ', () => {
    expect(passwordFormProblem('long-enough', 'long-enougH')).toMatch(/do not match/);
  });
  it('says when the new password is too short', () => {
    expect(passwordFormProblem('short', 'short')).toMatch(/at least 8/);
  });
});
