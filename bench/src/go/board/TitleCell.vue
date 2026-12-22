<template>
  <div>
    <a :href="Href()" :aria-current="active() ? 'true' : undefined" :class="TitleClass()" @click.prevent="Open">{{ Ticket().title }}</a>
    <div v-if="HasMeta()" class="meta">
      <ul v-if="Ticket().labels.length > 0">
        <li v-for="label in Ticket().labels" :key="label">{{ label }}</li>
      </ul>
      <span v-if="Ticket().parent"><Icon name="corner" /> 親: {{ Ticket().parent }}</span>
      <span v-if="Children() > 0">{{ ChildrenText() }}</span>
    </div>
  </div>
</template>

<script setup lang="go">
import (
	"strconv"
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"

	"example.com/bench/src/ticket"
)

//goesm:import "./Icon.vue"
var Icon js.Value

type Props struct {
	Ticket   ticket.Ticket `json:"ticket"`
	Children int           `json:"children"`
	Active   bool          `json:"active"`
}

emit := vue.Emitter()

func Ticket() ticket.Ticket { return props.Ticket }
func Children() int         { return props.Children }
func active() bool          { return props.Active }
func Href() string          { return "/tickets/" + props.Ticket.ID }
func HasMeta() bool {
	return len(props.Ticket.Labels) > 0 || props.Ticket.Parent != "" || props.Children > 0
}
func ChildrenText() string { return "子 " + strconv.Itoa(props.Children) + " 件" }
func TitleClass() string {
	if props.Ticket.Status == "done" {
		return "done"
	}
	return ""
}
func Open() { emit("open", props.Ticket.ID) }
</script>
