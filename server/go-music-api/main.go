// @title Go Music API
// @version 1.0
// @description 这是一个基于底层库构建的跨平台音乐搜索与解析统一 API 服务。
// @host localhost:8080
// @BasePath /
package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/guohuiyuan/go-music-api/router"
	"github.com/guohuiyuan/go-music-api/service"
)

func main() {
	service.CM.Load()
	fmt.Println("Cookies 已加载")

	r := router.SetupRouter()

	addr := strings.TrimSpace(os.Getenv("GO_MUSIC_API_LISTEN"))
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	fmt.Println("Music API Server listening on", addr)
	if err := r.Run(addr); err != nil {
		panic("Failed to start server: " + err.Error())
	}
}
