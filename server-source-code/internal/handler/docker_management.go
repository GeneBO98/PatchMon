package handler

import (
	"github.com/PatchMon/PatchMon/server-source-code/internal/middleware"
	"net/http"
)

const dockerStack = "coalesce(c.labels->>'com.docker.compose.project','')"
const dockerKey = "'docker:' || h.id || ':' || ltrim(c.name,'/')"
const dockerIdentity = "jsonb_build_array(c.image_name,c.image_tag," + dockerStack + ",c.labels->>'com.docker.compose.service')"
const dockerLock = `CASE
 WHEN ltrim(c.name,'/') LIKE 'nextcloud-aio-%' OR c.image_name LIKE '%nextcloud/all-in-one%' THEN 'Managed by Nextcloud AIO'
 WHEN ` + dockerStack + ` IN ('patchmon','patchmonpilot') THEN 'Protected PatchMon infrastructure'
 WHEN c.labels ? 'com.docker.swarm.service.name' THEN 'Managed by Docker Swarm'
 WHEN c.image_name LIKE '%@%' OR c.image_tag IN ('<none>','') THEN 'A tagged image is required'
 ELSE coalesce((SELECT data->'holds'->h.id->>ltrim(c.name,'/') FROM fleet_evidence WHERE id='compose-policy'),'') END`

// An approval follows a replacement but cannot transfer to a different image or stack.
// Protection follows the name even if a container's image changes.
const dockerRestriction = `coalesce(nullif(` + dockerLock + `,''), (SELECT CASE
 WHEN data->>'mode'='protect' THEN 'Protected in Docker Management'
 WHEN data->'identity' IS DISTINCT FROM ` + dockerIdentity + ` THEN 'Image or stack changed. Review in Docker Management'
 WHEN data->>'mode'='approve' THEN '' ELSE 'Approval required' END
 FROM fleet_evidence WHERE id=` + dockerKey + `),
 (SELECT CASE WHEN data->'hosts'->h.id ? ltrim(c.name,'/') THEN ''
 ELSE 'Review in Docker Management' END FROM fleet_evidence WHERE id='compose-policy'),
 'Review in Docker Management')`

const writeDockerPolicy = `WITH targets AS (
 SELECT ` + dockerKey + ` AS key, ` + dockerIdentity + ` AS identity
 FROM docker_containers c JOIN hosts h ON h.id=c.host_id
 WHERE c.id=ANY($1::text[]) AND lower(c.status)='running'
 AND h.agent_version LIKE '%-fleet.managed.%' AND (` + dockerLock + `)=''
)
INSERT INTO fleet_evidence(id,data)
 SELECT key,jsonb_build_object('identity',identity,'mode',$2::text,'actor',$3::text) FROM targets
 WHERE (SELECT count(*) FROM targets)=cardinality($1::text[])
 ON CONFLICT(id) DO UPDATE SET data=excluded.data,collected=now()`

func (f Fleet) DockerPolicy(w http.ResponseWriter, r *http.Request) {
	var req struct {
		IDs  []string
		Mode string
	}
	ctx := r.Context()
	actor, _ := ctx.Value(middleware.UserIDKey).(string)
	if actor == "" || decodeJSON(r, &req) != nil || len(req.IDs) == 0 || len(req.IDs) > 500 || (req.Mode != "approve" && req.Mode != "protect") {
		Error(w, 400, "Select containers and a policy")
		return
	}
	n, err := f.DB.DB(ctx).Exec(ctx, writeDockerPolicy, req.IDs, req.Mode, actor)
	if err != nil || n != int64(len(req.IDs)) {
		Error(w, 409, "Inventory changed or target is locked. Refresh and try again.")
		return
	}
	JSON(w, 200, map[string]int{"changed": len(req.IDs)})
}
