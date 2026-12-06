#!/bin/bash
exec docker compose -p repopatch-mcp --env-file /dev/null "$@"
