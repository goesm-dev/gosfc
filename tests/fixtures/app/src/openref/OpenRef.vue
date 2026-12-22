<template>
  <div>
    <Open ref="open" />
    <button class="open-add" @click="Add">{{ got }}</button>
  </div>
</template>

<script setup lang="go">
import (
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"
)

//goesm:import "./open.js" Open
var Open js.Value

open := vue.NewRef(js.Null())
got := vue.NewRef(0)

func Add() { got.Set(open.Get().Call("add", 2).Int()) }
</script>
