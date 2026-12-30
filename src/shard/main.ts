import { envString } from '../common/config.ts';
import { runShard } from './server.ts';

const id = envString('SHARD_ID');
runShard({
  url: envString('GATEWAY_URL'),
  id,
  token: envString('SHARD_TOKEN'),
  onClose: () => {
    console.log(`${id}: the gateway closed the connection, stopping`);
    process.exit(0);
  },
});
console.log(`${id}: started`);
