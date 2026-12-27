import { makeQuota } from '../../src/fake/quota.ts';
import { quotaContract } from './suites/quota.ts';

quotaContract(makeQuota);
