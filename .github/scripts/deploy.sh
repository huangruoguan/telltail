#!/usr/bin/env bash
# Only invoked by the trusted GitHub workflow after the release has been verified.
set -euo pipefail
cd "$1"
[[ "$AWS_REGION" == us-east-2 && "$TARGET_ACCOUNT" =~ ^[0-9]{12}$ ]]
stack=telltail-staging
functions=("$stack-web" "$stack-analysis")
template="$stack.template.json"
bucket="telltail-1517973494-$TARGET_ACCOUNT-$AWS_REGION"
types=(AWS::Lambda::Function AWS::Lambda::Permission AWS::ApiGatewayV2::Route
       AWS::ApiGatewayV2::Stage AWS::ApiGatewayV2::Integration)
args=(--stack-name "$stack" --template-body "file://$template"
      --role-arn "arn:aws:iam::$TARGET_ACCOUNT:role/$stack-cloudformation"
      --resource-types "${types[@]}")
failure() {
  printf '%s\n' "$1" >&2
  exit 1
}

# Check both named packages before the first write, independent of template order.
jq -e '[.Resources[] | select(.Type=="AWS::Lambda::Function")] | length == 2' "$template" > /dev/null \
  || failure "Expected exactly two Lambda functions."
for i in "${!functions[@]}"; do
  key=$(jq -er --arg name "${functions[$i]}" '.Resources[] | select(.Type=="AWS::Lambda::Function"
    and .Properties.FunctionName==$name) | .Properties.Code.S3Key' "$template") \
    || failure "Missing package for ${functions[$i]}."
  [[ "$key" =~ ^[a-f0-9]{64}\.zip$ && -f "asset.$key" ]] || failure "Invalid package for ${functions[$i]}."
  keys[$i]=$key
  digests[$i]=$(openssl dgst -sha256 -binary "asset.$key" | openssl base64 -A)
done
[[ "${digests[0]}" != "${digests[1]}" ]] || failure "Lambda packages must be distinct."

# Never replace a release object. Reusing an existing digest is safe to retry.
for i in "${!functions[@]}"; do
  key=${keys[$i]}
  if ! result=$(aws s3api put-object --bucket "$bucket" --key "$key" --body "asset.$key" \
    --expected-bucket-owner "$TARGET_ACCOUNT" --checksum-sha256 "${digests[$i]}" --if-none-match '*' 2>&1); then
    [[ "$result" == *"(PreconditionFailed)"* ]] || failure "$result"
  fi
done

if status=$(aws cloudformation describe-stacks --stack-name "$stack" \
    --query 'Stacks[0].StackStatus' --output text 2>&1); then
  case "$status" in
    CREATE_COMPLETE|UPDATE_COMPLETE|UPDATE_ROLLBACK_COMPLETE) ;;
    *) failure "Refusing deployment while $stack is $status" ;;
  esac
  if result=$(aws cloudformation update-stack "${args[@]}" 2>&1); then
    aws cloudformation wait stack-update-complete --stack-name "$stack"
  elif [[ "$result" != *"(ValidationError)"*"No updates are to be performed"* ]]; then
    failure "$result"
  fi
elif [[ "$status" == *"(ValidationError)"*"Stack with id $stack does not exist"* ]]; then
  aws cloudformation create-stack "${args[@]}" > /dev/null
  aws cloudformation wait stack-create-complete --stack-name "$stack"
else
  failure "$status"
fi

for i in "${!functions[@]}"; do
  actual=$(aws lambda get-function-configuration --function-name "${functions[$i]}" --query CodeSha256 --output text)
  [[ "$actual" == "${digests[$i]}" ]] || failure "${functions[$i]} package digest differs from the tested ZIP."
done
url=$(aws cloudformation describe-stacks --stack-name "$stack" \
  --query "Stacks[0].Outputs[?OutputKey=='WebhookURL'].OutputValue | [0]" --output text)
[[ "$url" =~ ^https://[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com/ring/webhook$ ]] || failure "Unexpected API endpoint."
# A missing signature must be rejected even while the integration secret is empty.
for attempt in 1 2 3 4 5; do
  code=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' \
    --header 'Content-Type: application/json' --data '{}' "$url") || code=000
  if [[ "$code" == 401 ]]; then
    echo "Verified both Lambda ZIPs and unsigned webhook rejection for $GITHUB_SHA." >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  [[ "$code" != 2* ]] || failure "The API accepted an unsigned webhook."
  sleep 4
done
failure "Webhook smoke test failed with HTTP $code."
