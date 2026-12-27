// 真的登入程式要通過和替身同一套約定測試。設定是正式環境（只信任 Google），對外連線接到假的 Google。
import { authContract } from '../contract/suites/auth.ts';
import { makeReal } from './real.ts';

authContract(({ now }) => makeReal({ now }));
