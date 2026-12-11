#!/usr/bin/env bash
# Prepares an Azure DevOps organization for the CI integration test:
#   - a project (Basic process) holding one test repository with a `main` branch;
#   - the CI service principal added to the organization (Basic) as project Contributor.
# Run once by an organization owner, signed in with `az login` in the organization's tenant.
#
#   scripts/setup-ado-test-repo.sh <org> <project> <repo> <service-principal-object-id>
#
# Idempotent: existing items are kept.
set -euo pipefail

org=${1:?organization}; project=${2:?project}; repo=${3:?repository}; sp=${4:?service principal object id}
token=$(az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv)
api() { local method=$1 url=$2; shift 2; curl -sS -f -X "$method" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' "$url" "$@"; }
base="https://dev.azure.com/$org"

# 1. Project
pid=$(api GET "$base/_apis/projects?api-version=7.1" | jq -r --arg p "$project" '.value[] | select(.name==$p) | .id')
if [ -z "$pid" ]; then
  process=$(api GET "$base/_apis/process/processes?api-version=7.1" | jq -r '.value[] | select(.name=="Basic") | .id')
  op=$(api POST "$base/_apis/projects?api-version=7.1" -d "$(jq -n --arg n "$project" --arg p "$process" \
    '{name:$n, description:"Integration tests of open source packages", visibility:"private",
      capabilities:{versioncontrol:{sourceControlType:"Git"}, processTemplate:{templateTypeId:$p}}}')" | jq -r .url)
  for _ in $(seq 1 30); do
    [ "$(api GET "$op" | jq -r .status)" = succeeded ] && break; sleep 2
  done
  pid=$(api GET "$base/_apis/projects/$project?api-version=7.1" | jq -r .id)
  echo "project $project created ($pid)"
else
  echo "project $project exists ($pid)"
fi

# 2. Repository with a main branch
rid=$(api GET "$base/$pid/_apis/git/repositories?api-version=7.1" | jq -r --arg r "$repo" '.value[] | select(.name==$r) | .id')
if [ -z "$rid" ]; then
  rid=$(api POST "$base/$pid/_apis/git/repositories?api-version=7.1" -d "$(jq -n --arg n "$repo" --arg p "$pid" '{name:$n, project:{id:$p}}')" | jq -r .id)
  echo "repository $repo created ($rid)"
fi
if [ "$(api GET "$base/$pid/_apis/git/repositories/$rid/refs?filter=heads/main&api-version=7.1" | jq '[.value[] | select(.name=="refs/heads/main")] | length')" = 0 ]; then
  readme=$(printf '# %s\n\nScratch repository for CI integration tests. Tests write and delete files under\n`tinacms-gitprovider-it/`.\n' "$repo" | base64 | tr -d '\n')
  api POST "$base/$pid/_apis/git/repositories/$rid/pushes?api-version=7.1" -d "$(jq -n --arg c "$readme" \
    '{refUpdates:[{name:"refs/heads/main", oldObjectId:"0000000000000000000000000000000000000000"}],
      commits:[{comment:"Initial commit", changes:[{changeType:"add", item:{path:"/README.md"},
      newContent:{content:$c, contentType:"base64encoded"}}]}]}')" >/dev/null
  echo "branch main initialized"
fi

# 3. Service principal: Basic access level, Contributor of the project
api POST "https://vsaex.dev.azure.com/$org/_apis/serviceprincipalentitlements?api-version=7.1-preview.1" -d "$(jq -n --arg sp "$sp" --arg p "$pid" \
  '{accessLevel:{accountLicenseType:"express"},
    servicePrincipal:{origin:"aad", originId:$sp, subjectKind:"servicePrincipal"},
    projectEntitlements:[{group:{groupType:"projectContributor"}, projectRef:{id:$p}}]}')" \
  | jq -r '"service principal: " + (if .isSuccess then "added" else (.operationResult.errors | tostring) end)'
