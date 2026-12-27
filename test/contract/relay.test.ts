import { makeRelay } from '../../src/fake/relay.ts';
import { relayContract } from './suites/relay.ts';

relayContract(makeRelay);
