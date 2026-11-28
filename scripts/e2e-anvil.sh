#!/usr/bin/env bash
# Full local E2E for HSP Agent Allowance on anvil (chain 31337) with the MOCK HSP adapter.
#   bash scripts/e2e-anvil.sh
# Flow: anvil -> deploy HSPAllowance -> fund test wallets -> owner creates grant (10/25 USDC,
# 7-day expiry, payee1+payee2) -> owner registers invoice 5 USDC to payee1 -> agent sweep
# (mock HSP) -> verify on-chain: invoice settled, spent 5, mock HSP order recorded.
# Logs go to .e2e-logs/ (gitignored). No real HSP payment is made — the mock adapter is
# clearly labelled MOCK in every log line.
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="$PATH:/home/hatch/.foundry/bin"
mkdir -p .e2e-logs
LOG=.e2e-logs/e2e-anvil-$(date +%Y%m%dT%H%M%S).log
exec > >(tee "$LOG") 2>&1

RPC=http://127.0.0.1:8546
KEYS=~/workspace/hsk/keys
key_of() { python3 -c "import json;d=json.load(open('$KEYS/$1.json'));print(d['data'][0]['private_key'])"; }
addr_of() { python3 -c "import json;d=json.load(open('$KEYS/$1.json'));print(d['data'][0]['address'])"; }

OWNER_KEY=$(key_of owner); AGENT_KEY=$(key_of agent)
OWNER=$(addr_of owner); AGENT=$(addr_of agent); PAYEE1=$(addr_of payee1); PAYEE2=$(addr_of payee2)

echo "== starting a fresh anvil on :8546 (killing any stale anvil first) =="
pkill -x anvil 2>/dev/null || true
sleep 1
anvil --port 8546 > .e2e-logs/anvil.log 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT
for i in $(seq 1 20); do cast block-number --rpc-url $RPC > /dev/null 2>&1 && break; sleep 0.5; done
cast block-number --rpc-url $RPC
cast balance 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --rpc-url $RPC
# Funder key is taken from anvil's OWN log (never from memory — a remembered key was
# wrong once already and cost a debug round).
ANVIL_KEY0=$(awk '/Private Keys/{f=1} f && /\(0\) 0x/{print; exit}' .e2e-logs/anvil.log | grep -oE "0x[a-fA-F0-9]{64}")
[ -n "$ANVIL_KEY0" ] || { echo "FAIL: could not read funder key from anvil log"; exit 1; }
echo "funder: $(cast wallet address --private-key "$ANVIL_KEY0")"

echo "== funding test wallets (1 ETH each from anvil account 0) =="
for addr in "$OWNER" "$AGENT" "$PAYEE1" "$PAYEE2"; do
  cast send "$addr" --value 1ether --private-key $ANVIL_KEY0 --rpc-url $RPC --silent > /dev/null
done
cast balance "$OWNER" --rpc-url $RPC

echo "== deploying HSPAllowance =="
DEPLOY_OUT=$(cd contracts && forge script script/DeployHSPAllowance.s.sol --rpc-url $RPC --private-key "$OWNER_KEY" --broadcast 2>&1)
echo "$DEPLOY_OUT" | tail -3
ALLOWANCE=$(echo "$DEPLOY_OUT" | grep -oE "0x[a-fA-F0-9]{40}" | tail -1)
echo "ALLOWANCE=$ALLOWANCE"
[ -n "$ALLOWANCE" ] || { echo "FAIL: no contract address"; exit 1; }

echo "== owner creates grant 0 (agent, per-cap 10 USDC, total 25 USDC, 7 days, payee1+payee2) =="
EXPIRY=$(( $(date +%s) + 7*24*3600 ))
cast send "$ALLOWANCE" "createGrant(address,uint256,uint256,uint64,address[])" "$AGENT" 10000000 25000000 "$EXPIRY" "[$PAYEE1,$PAYEE2]" --private-key "$OWNER_KEY" --rpc-url $RPC > /dev/null
cast call "$ALLOWANCE" "isActive(uint256)(bool)" 0 --rpc-url $RPC

echo "== owner registers invoice (5 USDC to payee1) =="
ORDER_ID=$(cast keccak "invoice-1")
cast send "$ALLOWANCE" "createInvoice(uint256,bytes32,address,uint256,string)" 0 "$ORDER_ID" "$PAYEE1" 5000000 "data-labeling batch 7" --private-key "$OWNER_KEY" --rpc-url $RPC > /dev/null

echo "== agent sweep (MOCK HSP adapter) =="
cd agent
RPC_URL=$RPC CHAIN_ID=31337 ALLOWANCE_ADDRESS="$ALLOWANCE" AGENT_KEY_FILE="$KEYS/agent.json" HSP_ADAPTER=mock npx tsx src/agent.ts
cd ..

echo "== verifying on-chain state =="
cd agent
RPC_URL=$RPC CHAIN_ID=31337 npx tsx src/verify.ts "$ALLOWANCE" 0 "$ORDER_ID" | tee /tmp/verify.json
cd ..

echo "== checks =="
python3 -c "
import json
v = json.load(open('/tmp/verify.json'))
assert v['invoice']['settled'] is True, 'invoice not settled'
assert v['invoice']['hspOrderId'] == 'mock-hsp-0001', v['invoice']['hspOrderId']
assert v['grant']['spent'] == '5000000', v['grant']['spent']
print('PASS: invoice settled=true, hspOrderId=mock-hsp-0001, grant spent=5000000 (5 USDC)')
"
ACTIVITY=$(tail -5 agent/data/activity.jsonl)
echo "activity tail:"
echo "$ACTIVITY"
echo "$ACTIVITY" | grep -q '"kind":"settled"' && echo "PASS: activity log has settled entry" || { echo "FAIL: no settled entry"; exit 1; }
echo "$ACTIVITY" | grep -q '"adapter":"mock"' && echo "PASS: settlement labelled mock" || { echo "FAIL: mock label missing"; exit 1; }
echo "E2E ANVIL PASSED — grant 0, invoice 5 USDC to payee1, settled via mock HSP order (see activity log)"
