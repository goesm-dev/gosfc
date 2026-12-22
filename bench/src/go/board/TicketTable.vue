<template>
  <table>
    <thead>
      <tr><th></th><th>題名</th><th>状態</th><th>優先度</th><th>担当</th><th>期限</th><th>更新</th></tr>
    </thead>
    <tbody>
      <tr v-for="t in Tickets()" :key="t.id" :class="RowClass(t.id)">
        <td><SelectBox :checked="IsSelected(t.id)" :label="`${t.title} を選択`" @change="Toggle(t.id)" /></td>
        <td><TitleCell :ticket="t" :children="ChildCount(t.id)" :active="IsActive(t.id)" @open="Open" /></td>
        <td><StatusBadge :status="t.status" :progress="t.progress" @advance="Advance(t.id)" /></td>
        <td>{{ PriorityLabel(t.priority) }}</td>
        <td><PeopleList :ids="t.people" /></td>
        <td><DueLabel :due="t.due" :closed="t.status === 'done'" /></td>
        <td>{{ Ago(t.updated) }}</td>
      </tr>
    </tbody>
  </table>
</template>

<script setup lang="go">
import (
	"strconv"
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"

	"example.com/bench/src/ticket"
)

//goesm:import "./SelectBox.vue"
var SelectBox js.Value

//goesm:import "./TitleCell.vue"
var TitleCell js.Value

//goesm:import "./StatusBadge.vue"
var StatusBadge js.Value

//goesm:import "./PeopleList.vue"
var PeopleList js.Value

//goesm:import "./DueLabel.vue"
var DueLabel js.Value

type Props struct {
	Tickets  []ticket.Ticket `json:"tickets"`
	All      []ticket.Ticket `json:"all"`
	Active   string          `json:"active"`
	Selected map[string]bool `json:"selected"`
}

emit := vue.Emitter()

children := vue.NewComputed(func() map[string]int { return ticket.Children(props.All) })

func Tickets() []ticket.Ticket  { return props.Tickets }
func IsSelected(id string) bool { return props.Selected[id] }
func IsActive(id string) bool   { return props.Active == id }
func ChildCount(id string) int  { return children.Get()[id] }
func RowClass(id string) string {
	switch {
	case props.Active == id:
		return "active"
	case props.Selected[id]:
		return "selected"
	}
	return ""
}
func PriorityLabel(p int) string { return []string{"低", "中", "高"}[p] }
func Ago(at int) string          { return strconv.Itoa((1790000000-at)/3600) + " 時間前" }

func Toggle(id string)  { emit("toggle", id) }
func Advance(id string) { emit("advance", id) }
func Open(id string)    { emit("open", id) }
</script>
