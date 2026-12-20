import bpy, math,sys,os
from math import pi, sin, cos
from mathutils import Vector
from pathlib import Path
base=Path(__file__).resolve().parent
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.render.engine='CYCLES'
scene.cycles.samples=9
scene.cycles.use_denoising=True
scene.cycles.max_bounces=4
scene.render.resolution_x=1280
scene.render.resolution_y=720
scene.render.resolution_percentage=100
scene.render.fps=24
scene.render.threads_mode='FIXED'
scene.render.threads=5
scene.render.image_settings.file_format='PNG'
scene.render.use_persistent_data=True
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.world=bpy.data.worlds.new('Navy studio')
scene.world.color=(.08,.12,.20)
def mat(name,c,metal=0,rough=.3,glow=0):
 m=bpy.data.materials.new(name);m.use_nodes=True
 p=m.node_tree.nodes.get('Principled BSDF')
 for k,v in [('Base Color',(*c,1)),('Metallic',metal),('Roughness',rough),('Coat Weight',.24),('Emission Color',(*c,1)),('Emission Strength',glow)]:p.inputs[k].default_value=v
 return m
brass=mat('Champagne brass',(.78,.41,.102),.84,.22)
gold=mat('Brushed brass',(.88,.6,.23),.69,.31)
navy=mat('Midnight enamel',(.005,.036,.067),.35,.22)
black=mat('Blackened brass',(.011,.019,.029),.76,.23)
sea=mat('Petrol blue',(.012,.14,.15),.44,.26)
blue=mat('Aquamarine',(.018,.53,.49),.20,.22)
coral=mat('Vermilion',(.79,.085,.026),.2,.2)
moon=mat('Warm porcelain',(.88,.77,.55),.07,.27)
floor=mat('Studio',(.005,.019,.037),.04,.89)
floor.node_tree.nodes.get("Principled BSDF").inputs["Coat Weight"].default_value=0
sun=mat('Golden light',(1,.36,.035),.1,.27,2.6)
def done(m,parent=None,smooth=False,bevel=0):
 obj=bpy.context.object;obj.data.materials.append(m)
 if parent:obj.parent=parent
 if smooth:
  for p in obj.data.polygons:p.use_smooth=True
 if bevel:
  b=obj.modifiers.new('Machined edges','BEVEL');b.width=bevel;b.segments=3
  obj.modifiers.new('Normals','WEIGHTED_NORMAL')
 return obj
def cylinder(r,d,z,m,x=0,y=0,parent=None,b=.018):
 bpy.ops.mesh.primitive_cylinder_add(vertices=96,radius=r,depth=d,location=(x,y,z));return done(m,parent,False,min(b,r/4,d/4))
def orb(point,r,m,parent=None):
 bpy.ops.mesh.primitive_uv_sphere_add(segments=64,ring_count=32,radius=r,location=point);return done(m,parent,True)
def ring(r,t,z,m,parent=None,rot=(0,0,0),x=0,y=0):
 bpy.ops.mesh.primitive_torus_add(major_segments=128,minor_segments=10,major_radius=r,minor_radius=t,location=(x,y,z),rotation=rot);return done(m,parent,True)
def box(x,y,z,w,h,d,m,angle=0,parent=None):
 bpy.ops.mesh.primitive_cube_add(size=1,location=(x,y,z),rotation=(0,0,angle))
 o=bpy.context.object;o.dimensions=(w,h,d);bpy.ops.object.transform_apply(location=False,rotation=False,scale=True);return done(m,parent,False,min(w,h,d)*.2)
def axis(label,point=(0,0,0),parent=None):
 obj=bpy.data.objects.new(label,None);scene.collection.objects.link(obj);obj.location=point;obj.parent=parent;return obj
bpy.ops.mesh.primitive_plane_add(size=300,location=(0,0,-.01));done(floor)
for radius,height,z,m in [(2.21,.15,.08,black),(2.24,.09,.18,brass),(2.18,.29,.365,navy),(2.21,.05,.50,gold),(2.23,.06,.56,black),(2.18,.06,.61,brass),(2.12,.04,.64,navy),(1.75,.025,.665,sea),(1.62,.027,.68,navy)]:
 cylinder(radius,height,z,m,b=.038)
for z in [.27,.32,.42,.46]:ring(2.18,.007,z,brass)
for r in (2.1,1.86,1.76,1.62,1.48,1.15,.81,.54): ring(r,.008,.692 if r<=1.62 else .668,gold)
for i in range(120):
 a=2*pi*i/120; r=1.986
 box(r*cos(a),r*sin(a),.668,.186 if i%10==0 else .101 if i%5==0 else .046,.031 if i%10==0 else .012,.01,gold if i%5==0 else moon,a)
for i in range(12):
 a=2*pi*i/12
 cylinder(.034,.024,.69,moon if i%3 else brass,1.69*cos(a),1.69*sin(a))
for r,d,z,m in [(.52,.10,.74,brass),(.45,.08,.81,navy),(.34,.13,.88,brass),(.22,.82,1.29,black),(.14,1.06,1.55,brass)]:
 cylinder(r,d,z,m)
for r,z in [(.31,.93),(.235,1.02),(.234,1.12),(.232,1.23),(.232,1.35),(.21,1.55),(.18,1.73),(.17,1.86)]:ring(r,.018,z,gold)
orb((0,0,2.04),.47,sun)
for a in [0,pi/2]:ring(.485,.009,2.04,brass,rot=(pi/2,0,a))
ring(.48,.014,2.04,brass)
# Brass orrery with nested shafts, a counterweight and satellite.
arms=[]
for i,(r,z,h,rad,m,initial,period) in enumerate([(1.83,1.08,1.47,.242,coral,-.56,10.2),(1.38,1.32,1.99,.31,blue,2.8,6.7),(.84,1.57,1.78,.122,moon,1.3,3.12)]):
 a=axis('Orbital arm '+str(i));arms.append((a,initial,period))
 cylinder(.255,.09,z,brass,parent=a)
 box((r-.4)/2,0,z,r+.4,.083,.055,gold,parent=a)
 cylinder(.10,.11,z,black,r,0,a)
 cylinder(.051,h-z,(h+z)/2,brass,r,0,a)
 orb((-.39,0,z),.089,brass,a)
 orb((r,0,h),rad,m,a)
 if i==0:
  for rr in [.325,.354,.38]:ring(rr,.012,h,gold,a,(.26,.22,.08),r)
 if i==1:
  holder=axis('Moon arm',(r,0,h),a);arms.append((holder,-.65,2.36))
  ring(.46,.008,0,brass,holder)
  orb((.46,0,0),.075,moon,holder)
  ring(.313,.009,h,gold,a,(-.26,.15,0),r)
for i in range(5):
 a=2*pi*i/5+.3
 for r in [.91,1.27]:
  cylinder(.041,.014,.701,brass,r*cos(a),r*sin(a))
  box(r*cos(a),r*sin(a),.71,.054,.008,.004,black,a+.4)
def aim(o,p):o.rotation_euler=(Vector(p)-o.location).to_track_quat('-Z','Y').to_euler()
def area(p,target,size,power,col,y=None):
 bpy.ops.object.light_add(type='AREA',location=p);o=bpy.context.object;o.data.energy=power;o.data.color=col;o.data.shape='RECTANGLE';o.data.size=size;o.data.size_y=y or size;aim(o,target)
area((-3,-3,7),(0,0,1),4.5,610,(1,.83,.59))
area((1,4,4),(0,0,1),3,790,(.36,.77,1),1.3)
area((5,.4,2.9),(0,0,1),1,315,(1,.53,.28),4)
area((-5,-1,2),(0,0,1),2.3,175,(.22,.69,1),3)
bpy.ops.object.light_add(type='POINT',location=(0,0,2.04));bpy.context.object.data.energy=36;bpy.context.object.data.color=(1,.39,.085);bpy.context.object.data.shadow_soft_size=.52
bpy.ops.object.camera_add();cam=bpy.context.object;scene.camera=cam
def go(index):
 shot=index//96; f=index%96; t=(f-12)/24+shot*3
 for a,x,period in arms:a.rotation_euler.z=x+2*pi*t/period
 if shot==0:
  a=-1.40+.07*t;d=8.6-.31*t;cam.location=(d*cos(a),d*sin(a),5.7-.14*t);cam.data.lens=46;target=(0,0,.95)
 elif shot==1:
  a=-.56+2*pi*t/10.2;d=5.2;cam.location=(d*cos(a-.45),d*sin(a-.45),3.14+.15*(t-3));cam.data.lens=57;target=(1.26*cos(a),1.26*sin(a),1.56)
 else:
  a=-1.4+.092*(t-6);d=1.3+.6*(t-6);cam.location=(d*cos(a),d*sin(a),9.1-.35*(t-6));cam.data.lens=32;target=(0,0,.94)
 aim(cam,target)
 scene.render.filepath=str(base/'frames'/('%04d.png'%index));bpy.ops.render.render(write_still=True)
for frame in sys.argv[sys.argv.index('--')+1:]:
 if frame=='all':
  for i in range(288):
   if not (base/'frames'/('%04d.png'%i)).exists():go(i)
 else:go(int(frame))
