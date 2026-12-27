import { makeApp } from '../../src/fake/app.ts';
import { appContract } from './suites/app.ts';

appContract(makeApp);
