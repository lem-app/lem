# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# When a pull request last changed its base, for queue.sh and queue-entries.sh:
# a query of $o, $r and $n, and what reads the time, or "never", from its answer.
# GitHub records its own move, when the branch below merged and is deleted, as
# another event than a person's.
# shellcheck disable=SC2034 # read by the scripts that source this
BASE_CHANGE_QUERY='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[BASE_REF_CHANGED_EVENT,AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT],last:1){nodes{... on BaseRefChangedEvent{createdAt} ... on AutomaticBaseChangeSucceededEvent{createdAt}}}}}}'
BASE_CHANGE_TIME='.data.repository.pullRequest.timelineItems.nodes[0].createdAt // "never"'
