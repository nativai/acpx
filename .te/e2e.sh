#!/bin/bash
# brick b10cf6a3 TE e2e — the REAL CLI (this worktree's dist/cli.js @ c6a70b55) on REAL records in a throwaway HOME.
# Every close's rc is captured DIRECTLY ($? of the acpx command itself, never through a pipe, $(...) or basename).
W=/workspace/projects/acpx/te-b10cf6a3
D=$(mktemp -d /tmp/te-b10-e2e-XXXXXX)
MOCK="node $W/dist-test/test/mock-agent.js"
mkdir -p "$D/cwd" "$D/out"
echo "HEAD=$(git -C $W rev-parse HEAD) D=$D"
run() { env -i PATH="$PATH" HOME="$D" ACPX_BRICK_POOL_DIR="$D/nopool" node "$W/dist/cli.js" "$@"; }
closedOf() { node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({closed:r.closed,closed_at:r.closed_at??null,pid:r.pid??null}))' "$D/.acpx/sessions/$1.json"; }
newSession() { run --agent "$MOCK" --approve-all --cwd "$D/cwd" --format json sessions new --no-parent 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.split("\n")){try{const o=JSON.parse(l);if(o.acpxRecordId){console.log(o.acpxRecordId);return}}catch{}}})'; }
closeRow() { # $1 label, $2 id, rest = extra args; prints rc + outputs + record
  local label=$1 id=$2; shift 2
  run --agent "$MOCK" --cwd "$D/cwd" "$@" sessions close --session-id "$id" >"$D/out/$label.stdout" 2>"$D/out/$label.stderr"
  local rc=$?
  echo "== $label id=$id rc=$rc record=$(closedOf "$id")"
  sed 's/^/   stdout| /' "$D/out/$label.stdout"; sed 's/^/   stderr| /' "$D/out/$label.stderr"
  eval "RC_$label=$rc"
}

echo "### E1 open session WITH a live owner (one real turn through the mock agent), text close"
S1=$(newSession); run --agent "$MOCK" --approve-all --cwd "$D/cwd" prompt --session-id "$S1" "echo hello" >"$D/out/E1p.out" 2>&1; echo "   prompt rc=$? record=$(closedOf "$S1")"
closeRow E1 "$S1"
echo "### E2 close of the SAME, already-closed session (idempotent?)"
closeRow E2 "$S1"
echo "### E3 json close of a session with a live owner"
S3=$(newSession); run --agent "$MOCK" --approve-all --cwd "$D/cwd" prompt --session-id "$S3" "echo hi" >/dev/null 2>&1; echo "   prompt rc=$?"
closeRow E3 "$S3" --format json
echo "### E4 close of a never-prompted session (no owner)"
S4=$(newSession); closeRow E4 "$S4"
echo "### E5 --after-turn close of an idle session (owner alive, no turn)"
S5=$(newSession); run --agent "$MOCK" --approve-all --cwd "$D/cwd" prompt --session-id "$S5" "echo hi" >/dev/null 2>&1; echo "   prompt rc=$?"
closeRow E5 "$S5" --format json
echo "   (E5 used --format json; flag --after-turn below)"
S5b=$(newSession); run --agent "$MOCK" --approve-all --cwd "$D/cwd" prompt --session-id "$S5b" "echo hi" >/dev/null 2>&1
run --agent "$MOCK" --cwd "$D/cwd" sessions close --after-turn --session-id "$S5b" >"$D/out/E5b.stdout" 2>"$D/out/E5b.stderr"; rc=$?
echo "== E5b --after-turn id=$S5b rc=$rc record=$(closedOf "$S5b")"; sed 's/^/   stdout| /' "$D/out/E5b.stdout"; sed 's/^/   stderr| /' "$D/out/E5b.stderr"

echo "### E6 RACE: close vs a concurrent reopen, N rounds; invariant: rc0 <=> read-back closed:true and no NOT-closed line; rc6 <=> NOT-closed line"
N=${N:-25}; viol=0; c0=0; c6=0; other=0
for i in $(seq 1 $N); do
  S=$(newSession)
  run --agent "$MOCK" --cwd "$D/cwd" sessions close --session-id "$S" >"$D/out/r$i.stdout" 2>"$D/out/r$i.stderr" & cpid=$!
  sleep 0.0$((RANDOM % 9)); run --agent "$MOCK" --cwd "$D/cwd" sessions reopen "$S" >"$D/out/r$i.reopen" 2>&1 &
  wait $cpid; rc=$?; wait
  so=$(grep -c '^closed: true (read back' "$D/out/r$i.stdout"); nc=$(grep -c 'was NOT closed' "$D/out/r$i.stderr")
  case $rc in 0) c0=$((c0+1)); [ "$so" = 1 ] && [ "$nc" = 0 ] || { viol=$((viol+1)); echo "VIOLATION r$i rc=0 so=$so nc=$nc"; };;
              6) c6=$((c6+1)); [ "$so" = 0 ] && [ "$nc" = 1 ] || { viol=$((viol+1)); echo "VIOLATION r$i rc=6 so=$so nc=$nc"; }
                 echo "  r$i rc=6:"; sed 's/^/   stdout| /' "$D/out/r$i.stdout"; sed 's/^/   stderr| /' "$D/out/r$i.stderr"
                 # E7: execute the printed recovery advice LITERALLY from the state it left behind
                 adv=$(grep -o 'Repeat `acpx sessions close --session-id [^`]*`' "$D/out/r$i.stderr" | sed 's/^Repeat `acpx //; s/`$//')
                 echo "  E7 advice argv: acpx $adv"; run --agent "$MOCK" --cwd "$D/cwd" $adv >"$D/out/r$i.adv" 2>&1; arc=$?
                 echo "  E7 rc=$arc record=$(closedOf "$S")";;
              *) other=$((other+1)); echo "  r$i rc=$rc (other)"; sed 's/^/   out| /' "$D/out/r$i.stdout" "$D/out/r$i.stderr";;
  esac
done
echo "E6 SUMMARY N=$N rc0=$c0 rc6=$c6 other=$other violations=$viol"
echo "HEAD_AFTER=$(git -C $W rev-parse HEAD)"
echo "throwaway=$D"
