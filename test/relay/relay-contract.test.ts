// 真的 src/relay 要通過約定的同一套案例：單獨一次，接在整個後端上再一次
import { appContract } from '../contract/suites/app.ts';
import { relayContract } from '../contract/suites/relay.ts';
import { makeRelayApp, relayModule } from './relay-app.ts';

relayContract(async (o) => (await relayModule()).makeRelay(o));
appContract(makeRelayApp);
