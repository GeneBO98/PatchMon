package client

import (
	"context"
	"fmt"
	"time"
)

func (c *Client) FleetResult(id, action, container, status string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	url := fmt.Sprintf("%s/api/%s/fleet/%s/result", c.config.PatchmonServer, c.config.APIVersion, id)
	resp, err := c.client.R().SetContext(ctx).SetHeader("Content-Type", "application/json").SetHeader("X-API-ID", c.credentials.APIID).SetHeader("X-API-KEY", c.credentials.APIKey).SetBody(map[string]string{"action": action, "container": container, "status": status}).Post(url)
	if err != nil {
		return err
	}
	if resp.StatusCode() != 200 {
		return fmt.Errorf("fleet request refused: %d", resp.StatusCode())
	}
	return nil
}
