import { makeAuth } from '../../src/fake/auth.ts';
import { authContract } from './suites/auth.ts';

authContract(makeAuth);
