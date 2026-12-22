import { describe, it, expect } from '@jest/globals';
import { retiredJobTitleName, retiredJobTitleHeader, retiredJobTitleMessage } from '../lib/job-title.js';

// The old job title names, sent to be refused.
const OLD = ['jobTitle', 'job_title', 'jobTitleId']; // vocabulary-allow: the old names

describe('the job title is job_title_name; the old names are refused', () => {
  it('finds an old name in a body, a query, a nested settings object or a bulk row', () => {
    for (const name of OLD) expect(retiredJobTitleName({ email: 'a@x.test', [name]: 'Lead' })).toBe(name);
  });

  it('accepts job_title_name and anything that is not an object', () => {
    expect(retiredJobTitleName({ job_title_name: 'Lead' })).toBeNull();
    expect(retiredJobTitleName(undefined)).toBeNull();
    expect(retiredJobTitleName(null)).toBeNull();
    expect(retiredJobTitleName(['jobTitle'])).toBeNull(); // vocabulary-allow: an old name inside an array is not a field
  });

  it('finds an old CSV column, ignoring spaces around it', () => {
    expect(retiredJobTitleHeader(['email', ' jobTitle ', 'department'])).toBe('jobTitle'); // vocabulary-allow: the old column, refused
    expect(retiredJobTitleHeader(['email', 'title'])).toBe('title');
    expect(retiredJobTitleHeader(['email', 'Title'])).toBe('Title');
    expect(retiredJobTitleHeader(['email', 'Job Title'])).toBe('Job Title');
    expect(retiredJobTitleHeader(['email', 'JobTitle'])).toBe('JobTitle'); // vocabulary-allow: the old column, refused
    expect(retiredJobTitleHeader(['email', 'job_title_name'])).toBeNull();
    expect(retiredJobTitleHeader(undefined)).toBeNull();
  });

  it('says which name to use', () => {
    expect(retiredJobTitleMessage('job_title')).toBe('job_title is no longer accepted; use job_title_name.'); // vocabulary-allow: the old name, quoted
  });
});
