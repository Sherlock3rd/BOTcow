import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseChatResponse} from './chat-model.mjs';

test('independent chat marker is removed and cannot contain nested routes',()=>{
  assert.deepEqual(parseChatResponse('#CHAT 糖收下啦'),{kind:'answer',text:'糖收下啦',referenceIndependent:true});
  for(const value of ['#CHAT','#CHAT ','#CHAT #TASK','#CHAT hi #READ {}'])
    assert.throws(()=>parseChatResponse(value));
  assert.deepEqual(parseChatResponse('普通回复'),{kind:'answer',text:'普通回复'});
});
