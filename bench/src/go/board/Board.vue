<template>
  <section class="board">
    <header>
      <h1>チケット {{ visible.length }} / {{ total }} 件</h1>
      <input v-model="query" type="search" placeholder="検索">
      <button id="sort" type="button" @click="Reverse">並べ替え</button>
      <button id="add" type="button" @click="Add">追加</button>
      <button id="tick" type="button" @click="Tick">{{ ticks }}</button>
    </header>
    <TicketTable :tickets="visible" :all="tickets" :active="active" :selected="selected" @advance="Advance" @toggle="Toggle" @open="Open" />
  </section>
</template>

<script setup lang="go">
import (
	"maps"
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"

	"example.com/bench/src/ticket"
)

//goesm:import "./TicketTable.vue"
var TicketTable js.Value

type Props struct {
	Count int `json:"count"`
}

tickets := vue.NewRef(ticket.Make(props.Count))
query := vue.NewRef("")
desc := vue.NewRef(false)
ticks := vue.NewRef(0)
active := vue.NewRef("")
selected := vue.NewRef(map[string]bool{})

visible := vue.NewComputed(func() []ticket.Ticket { return ticket.Visible(tickets.Get(), query.Get(), desc.Get()) })
total := vue.NewComputed(func() int { return len(tickets.Get()) })

func Reverse() { desc.Set(!desc.Get()) }
func Tick()    { ticks.Set(ticks.Get() + 1) }
func Add() {
	n := len(tickets.Get())
	tickets.Set(append(tickets.Get()[:n:n], ticket.Make(n + 1)[n]))
}
func Advance(id string) { tickets.Set(ticket.Advance(tickets.Get(), id)) }
func Open(id string)    { active.Set(id) }
func Toggle(id string) {
	next := maps.Clone(selected.Get())
	next[id] = !next[id]
	selected.Set(next)
}
</script>
